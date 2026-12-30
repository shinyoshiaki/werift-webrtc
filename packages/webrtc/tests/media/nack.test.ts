/* eslint-disable @typescript-eslint/ban-ts-comment */
/* eslint-disable no-var */
/* eslint-disable @typescript-eslint/no-unused-vars */
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  GenericNack,
  type RtcpPacket,
  RtcpTransportLayerFeedback,
  RtpHeader,
  RtpPacket,
} from "../../../rtp/src";
import {
  LOST_SIZE,
  MAX_HOLES,
  MAX_NACK_STREAMS,
  NackHandler,
} from "../../src/media/receiver/nack";

const packet = (ssrc: number, sequenceNumber: number, timestamp = 0) =>
  new RtpPacket(
    new RtpHeader({ sequenceNumber, ssrc, timestamp }),
    Buffer.from(""),
  );

describe("media/nack", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("16bit rotate", () => {
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);
    nack.addPacket(packet(1, 65535));
    nack.addPacket(packet(1, 3));

    expect(nack.lostSeqNumbers).toEqual([0, 1, 2]);
    nack.close();
  });

  test("複数 SSRC を交互に受けても SSRC 間の seq を比較しない", () => {
    // Arrange
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);

    // Act: 離れた seq 空間の 2 SSRC を欠落なく交互に投入する。
    for (let i = 0; i < 5; i++) {
      nack.addPacket(packet(1, 100 + i));
      nack.addPacket(packet(2, 40000 + i));
    }

    // Assert: どちらの SSRC にもロスはない。
    expect(nack.ssrcs.sort()).toEqual([1, 2]);
    expect(nack.lostSeqNumbersOf(1)).toEqual([]);
    expect(nack.lostSeqNumbersOf(2)).toEqual([]);
    nack.close();
  });

  test("最初の媒体より先に届いた RTX は基点にならず、受信済みとして要求しない", () => {
    // Arrange
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);

    // Act: 101 と 203 が RTX で先に届き、媒体は 201 から続いて 202 から 204 を飛ばす
    nack.addPacket(packet(1, 101), true);
    nack.addPacket(packet(1, 203), true);
    nack.addPacket(packet(1, 201));
    nack.addPacket(packet(1, 205));

    // Assert: 102 から 200 も、受信済みの 203 も要求しない
    expect(nack.lostSeqNumbersOf(1)).toEqual([202, 204]);
    nack.close();
  });

  test("媒体が届かないまま RTX だけが届き続けても、覚える番号は上限で止まり、close で空になる", () => {
    // Arrange
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);

    // Act: 媒体より先に、上限の倍の番号を RTX で復元する
    for (let seq = 0; seq < LOST_SIZE * 2; seq++) {
      nack.addPacket(packet(1, seq), true);
    }
    const kept = nack.restoredCountOf(1);
    nack.close();

    // Assert
    expect(kept).toBe(LOST_SIZE);
    expect(nack.restoredCountOf(1)).toBe(0);
  });

  test("番号空間の半分を超えて先へ跳んだ媒体は、新しい位置から欠落を要求する", () => {
    // Arrange: 1001 が欠落している
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);
    nack.addPacket(packet(1, 1000));
    nack.addPacket(packet(1, 1002));

    // Act: 40000 へ跳び、40001 を失う。跳ぶ前の番号の RTX も届く
    nack.addPacket(packet(1, 40000));
    nack.addPacket(packet(1, 1001), true);
    nack.addPacket(packet(1, 40002));

    // Assert: 新しい位置の欠落だけを要求する
    expect(nack.lostSeqNumbersOf(1)).toEqual([40001]);
    nack.close();
  });

  test.each([
    // 32,767 個先までは欠落として、新しいほうから 150 個を求める
    { ahead: 32767, requested: 150 },
    { ahead: 32768, requested: 0 },
    { ahead: 32769, requested: 0 },
  ])(
    "媒体が $ahead 個先へ進むと、間の番号を $requested 個求める",
    ({ ahead, requested }) => {
      // Arrange: 100 を受信する
      const nack = new NackHandler(new MockRTCRtpReceiver() as any);
      nack.addPacket(packet(1, 100));

      // Act: ahead 個先の番号が届く
      nack.addPacket(packet(1, 100 + ahead));

      // Assert: 番号空間の半分以上の前進だけを新しい位置とする
      const lost = nack.lostSeqNumbersOf(1);
      nack.close();
      expect(lost).toEqual(
        Array.from(
          { length: requested },
          (_, i) => 100 + ahead - requested + i,
        ),
      );
    },
  );

  test("RTX が媒体より先の番号を復元しても、replay window の端で遅れた媒体を跳びと誤らない", () => {
    // Arrange: 媒体の最大は 1024、RTX が 1025 を復元し、1023 が欠落している
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);
    nack.addPacket(packet(1, 1022));
    nack.addPacket(packet(1, 1024));
    nack.addPacket(packet(1, 1025), true);

    // Act: 媒体の最大から 1023 個前の 1 と、続きの 1026 が届く
    nack.addPacket(packet(1, 1));
    const afterLate = nack.lostSeqNumbersOf(1);
    nack.addPacket(packet(1, 1026));

    // Assert: 1023 だけを求め続ける
    expect(afterLate).toEqual([1023]);
    expect(nack.lostSeqNumbersOf(1)).toEqual([1023]);
    nack.close();
  });

  test("RTX が媒体より先でも、媒体の最大から 32,768 を超える跳びを新しい位置とする", () => {
    // Arrange: 媒体の最大は 1000、RTX が 2000 を復元している
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);
    nack.addPacket(packet(1, 1000));
    nack.addPacket(packet(1, 2000), true);

    // Act: 媒体が 33,024 個先へ跳ぶ
    nack.addPacket(packet(1, 34024));

    // Assert: 跳んだ間の番号を求めない
    expect(nack.lostSeqNumbersOf(1)).toEqual([]);
    nack.close();
  });

  test("ずっと古い番号の RTX は、一周した後の欠落を隠さない", () => {
    // Arrange: 45,000 個前の番号 5000 を RTX が復元する
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);
    nack.addPacket(packet(1, 50000));
    nack.addPacket(packet(1, 5000), true);

    // Act: 媒体が一周し、次の周の 5000 が欠落する
    nack.addPacket(packet(1, 4999));
    nack.addPacket(packet(1, 5001));

    // Assert: 次の周の 5000 を求める
    expect(nack.lostSeqNumbersOf(1)).toContain(5000);
    nack.close();
  });

  test("跳んだ後、跳ぶ前の番号の RTX は一周した後の欠落を隠さない", () => {
    // Arrange: 3000 から 60000 へ跳んだ後、跳ぶ前の 2000 を RTX が復元する
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);
    nack.addPacket(packet(1, 3000));
    nack.addPacket(packet(1, 60000));
    nack.addPacket(packet(1, 2000), true);

    // Act: 媒体が一周し、次の周の 2000 が欠落する
    nack.addPacket(packet(1, 1999));
    nack.addPacket(packet(1, 2001));

    // Assert: 次の周の 2000 を求める
    expect(nack.lostSeqNumbersOf(1)).toContain(2000);
    nack.close();
  });

  test("跳んで一周した後は、媒体よりずっと先の RTX の番号を求めない", () => {
    // Arrange: 3000 から 60000 へ跳び、100 まで進む
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);
    nack.addPacket(packet(1, 3000));
    nack.addPacket(packet(1, 60000));
    nack.addPacket(packet(1, 100));

    // Act: 1,400 個先の 1500 を RTX が復元し、媒体が追い越す
    nack.addPacket(packet(1, 1500), true);
    nack.addPacket(packet(1, 1502));

    // Assert: 届いた 1500 は求めず、届いていない 1501 は求める
    expect(nack.lostSeqNumbersOf(1)).not.toContain(1500);
    expect(nack.lostSeqNumbersOf(1)).toContain(1501);
    nack.close();
  });

  test("NACK は欠落した SSRC 宛てに送られ、復元で解消される", async () => {
    // Arrange
    vi.useFakeTimers();
    const receiver = new MockRTCRtpReceiver();
    const nack = new NackHandler(receiver as any);
    const notified: GenericNack[] = [];
    nack.onPacketLost.subscribe((n) => notified.push(n));

    // Act: SSRC 1 は欠落なし、SSRC 2 は seq 11, 12 を失う。
    nack.addPacket(packet(1, 100));
    nack.addPacket(packet(2, 10));
    nack.addPacket(packet(1, 101));
    nack.addPacket(packet(2, 13));
    nack.addPacket(packet(1, 102));
    await vi.advanceTimersByTimeAsync(5);

    // Assert: 送信と通知はどちらも SSRC 2 宛てで、失った seq だけを含む。
    expect(receiver.nacks.length).toBeGreaterThan(0);
    expect(notified.length).toBe(receiver.nacks.length);
    for (const sent of [...receiver.nacks, ...notified]) {
      expect(sent.mediaSourceSsrc).toBe(2);
      expect(sent.lost).toEqual([11, 12]);
    }

    // Act: SSRC 2 の欠落を (RTX から復元したパケットとして) 受ける。
    nack.addPacket(packet(2, 11));
    nack.addPacket(packet(2, 12));
    const count = receiver.nacks.length;
    await vi.advanceTimersByTimeAsync(50);

    // Assert: ロスは解消し、送信 timer も止まる。
    expect(nack.lostSeqNumbersOf(2)).toEqual([]);
    expect(receiver.nacks.length).toBe(count);
    expect(vi.getTimerCount()).toBe(0);
    nack.close();
  });

  test("close() はすべての SSRC の timer を止める", () => {
    // Arrange
    vi.useFakeTimers();
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);
    for (const ssrc of [1, 2]) {
      nack.addPacket(packet(ssrc, 1));
      nack.addPacket(packet(ssrc, 5));
    }
    expect(vi.getTimerCount()).toBe(2);

    // Act
    nack.close();

    // Assert: timer と SSRC ごとの状態がすべて解放され、以降の投入も無視される。
    expect(vi.getTimerCount()).toBe(0);
    expect(nack.ssrcs).toEqual([]);
    nack.addPacket(packet(1, 10));
    nack.addPacket(packet(1, 20));
    expect(vi.getTimerCount()).toBe(0);
  });

  test("SSRC が入れ替わり続けても NACK 状態は上限を超えず、最も古い SSRC から timer ごと解放される", async () => {
    // Arrange: SSRC 1 が seq 2〜4 を失い、NACK timer が動いている。
    vi.useFakeTimers();
    const receiver = new MockRTCRtpReceiver();
    const nack = new NackHandler(receiver as any);
    nack.addPacket(packet(1, 1));
    nack.addPacket(packet(1, 5));
    expect(vi.getTimerCount()).toBe(1);

    // Act: 送信側が SSRC を上限を超えて次々に切り替える (各 SSRC も欠落する)。
    const total = MAX_NACK_STREAMS * 4;
    for (let ssrc = 2; ssrc <= total; ssrc++) {
      nack.addPacket(packet(ssrc, 100));
      nack.addPacket(packet(ssrc, 102));
    }

    // Assert: 状態と timer は直近 MAX_NACK_STREAMS 個の SSRC 分だけ残る。
    expect(nack.ssrcs.length).toBe(MAX_NACK_STREAMS);
    expect(nack.ssrcs).not.toContain(1);
    expect(nack.ssrcs).toContain(total);
    expect(vi.getTimerCount()).toBe(MAX_NACK_STREAMS);

    // Act: NACK 送信周期を進める。
    receiver.nacks.length = 0;
    await vi.advanceTimersByTimeAsync(5);

    // Assert: 解放済みの SSRC 1 宛ての NACK は出ない。
    expect(receiver.nacks.map((n) => n.mediaSourceSsrc)).not.toContain(1);
    nack.close();
  });

  test("受信中の SSRC は、新しい SSRC が上限まで増えても解放されない", () => {
    // Arrange
    const nack = new NackHandler(new MockRTCRtpReceiver() as any);
    nack.addPacket(packet(1, 1));

    // Act: 新しい SSRC の合間に SSRC 1 も受け続ける。
    for (let ssrc = 2; ssrc <= MAX_NACK_STREAMS * 2; ssrc++) {
      nack.addPacket(packet(ssrc, 1));
      nack.addPacket(packet(1, ssrc));
    }

    // Assert: 直近に受けた SSRC 1 は残り、欠落もない。
    expect(nack.ssrcs).toContain(1);
    expect(nack.lostSeqNumbersOf(1)).toEqual([]);
    nack.close();
  });

  describe("欠落の台帳 (NACK の要求と RTX の検証は同じ欠落を見る)", () => {
    test("要求中の欠落は検証でき、受信で要求と台帳から同時に消える", () => {
      // Arrange: seq 10 (ts 1000) と 12 (ts 3000) を受け、11 を失う。
      const nack = new NackHandler(new MockRTCRtpReceiver() as any);
      nack.addPacket(packet(1, 10, 1000));
      nack.addPacket(packet(1, 12, 3000));

      // Assert: 11 は要求中で、間の timestamp なら検証でき、範囲外や別番号は検証できない。
      expect(nack.lostSeqNumbersOf(1)).toEqual([11]);
      expect(nack.canRepair(1, 11, 2000, 0)).toBe(true);
      expect(nack.canRepair(1, 11, 9000, 0)).toBe(false);
      expect(nack.canRepair(1, 12, 3000, 0)).toBe(false);
      expect(nack.canRepair(2, 11, 2000, 0)).toBe(false);

      // Act: 11 が届く。
      nack.addPacket(packet(1, 11, 2000));

      // Assert: 要求も台帳も消える。
      expect(nack.lostSeqNumbersOf(1)).toEqual([]);
      expect(nack.canRepair(1, 11, 2000, 0)).toBe(false);
      nack.close();
    });

    test("前後の timestamp が逆順 (B フレーム) でも、その範囲と余裕の中なら検証できる", () => {
      // Arrange: ts 12000 の後に ts 9000 を受け、間の欠落 (実際は ts 6000) を検出する。
      const nack = new NackHandler(new MockRTCRtpReceiver() as any);
      nack.addPacket(packet(1, 10, 12000));
      nack.addPacket(packet(1, 12, 9000));

      // Assert: 余裕 3000 で 6000 は範囲内、余裕 0 なら範囲外。
      expect(nack.canRepair(1, 11, 6000, 3000)).toBe(true);
      expect(nack.canRepair(1, 11, 6000, 0)).toBe(false);
      nack.close();
    });

    test("要求は新しい 150 個までだが、それより古い欠落も台帳に残り検証できる", () => {
      // Arrange: seq 0 の次に 1001 を受け、1〜1000 を失う。
      const nack = new NackHandler(new MockRTCRtpReceiver() as any);
      nack.addPacket(packet(1, 0, 0));
      nack.addPacket(packet(1, 1001, 0));

      // Assert: 要求は末尾 150 個、台帳は 1000 個すべて。
      expect(nack.lostSeqNumbersOf(1)).toHaveLength(150);
      expect(nack.lostSeqNumbersOf(1)[0]).toBe(851);
      expect(nack.holeCountOf(1)).toBe(1000);
      expect(nack.canRepair(1, 1, 0, 0)).toBe(true);
      nack.close();
    });

    test("台帳の上限を超えた欠落は、要求と台帳から同時に消える", () => {
      // Arrange: seq 0 を受ける。
      const nack = new NackHandler(new MockRTCRtpReceiver() as any);
      nack.addPacket(packet(1, 0, 0));

      // Act: MAX_HOLES + 101 を受け、1〜MAX_HOLES + 100 を失う。
      nack.addPacket(packet(1, MAX_HOLES + 101, 0));

      // Assert: 台帳は上限まで。上限より古い番号は要求も検証もされない。
      expect(nack.holeCountOf(1)).toBe(MAX_HOLES);
      expect(nack.canRepair(1, 100, 0, 0)).toBe(false);
      expect(nack.lostSeqNumbersOf(1)).not.toContain(100);
      expect(nack.canRepair(1, 101, 0, 0)).toBe(true);
      nack.close();
    });

    test("再試行を使い切った欠落は要求をやめるが、台帳に残って検証できる", async () => {
      // Arrange
      vi.useFakeTimers();
      const receiver = new MockRTCRtpReceiver();
      const nack = new NackHandler(receiver as any);
      nack.addPacket(packet(1, 10, 0));
      nack.addPacket(packet(1, 12, 0));

      // Act: 再試行回数を超えるまで NACK 周期を進める。
      await vi.advanceTimersByTimeAsync(5 * (nack.retryCount + 3));

      // Assert: 要求は止まり timer も止まるが、欠落は検証できる。
      expect(receiver.nacks.length).toBeGreaterThan(0);
      expect(nack.lostSeqNumbersOf(1)).toEqual([]);
      await vi.advanceTimersByTimeAsync(10);
      expect(vi.getTimerCount()).toBe(0);
      expect(nack.canRepair(1, 11, 0, 0)).toBe(true);
      nack.close();
    });

    test("forget はその SSRC の要求と台帳を同時に消す", () => {
      // Arrange
      vi.useFakeTimers();
      const nack = new NackHandler(new MockRTCRtpReceiver() as any);
      nack.addPacket(packet(1, 10, 0));
      nack.addPacket(packet(1, 12, 0));

      // Act
      nack.forget(1);

      // Assert
      expect(nack.lostSeqNumbersOf(1)).toEqual([]);
      expect(nack.canRepair(1, 11, 0, 0)).toBe(false);
      expect(nack.ssrcs).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });

    test("番号の折り返し前の遅着パケットは、巨大な欠落として扱われない", () => {
      // Arrange: 65534, 65535, 0, 1 を受ける。
      const nack = new NackHandler(new MockRTCRtpReceiver() as any);
      for (const seq of [65534, 65535, 0, 1]) nack.addPacket(packet(1, seq));

      // Act: 折り返し前の 65533 が遅れて届く。
      nack.addPacket(packet(1, 65533));

      // Assert: 欠落は検出されない。
      expect(nack.lostSeqNumbersOf(1)).toEqual([]);
      expect(nack.holeCountOf(1)).toBe(0);
      nack.close();
    });
  });
});

class MockRTCRtpReceiver {
  rtcpSsrc = 0;
  followSrtpRekey() {}
  readonly nacks: GenericNack[] = [];
  dtlsTransport = {
    sendRtcp: async (packets: RtcpPacket[]) => {
      for (const p of packets) {
        if (
          p instanceof RtcpTransportLayerFeedback &&
          p.feedback instanceof GenericNack
        ) {
          this.nacks.push(p.feedback);
        }
      }
    },
  };
  sendRtcpPLI = () => {};
}
