import { describe, expect, test } from "vitest";
import { TwccFeedbackAdapter } from "../../src";
import { twccHistoryOf, twccSentInfo, wireTwccFeedback } from "./twccTestUtils";

// 受信の重複排除・世代対応・履歴の上限は tests/pbt/twcc の性質テストで確かめる。
// ここでは性質テストの生成器が作らない unwrap 基準の境界だけを固定例で残す。
describe("TwccFeedbackAdapter", () => {
  test("最初の feedback は最新送信番号を基準に世代を決める", () => {
    // Arrange: 2 周目の途中から履歴を持つ sender
    const adapter = new TwccFeedbackAdapter(60_000);
    adapter.onSent(twccSentInfo(0x10000 * 2 + 5, 100, 0));

    // Act: 16bit 番号 5 の feedback
    const out = adapter.onFeedback(wireTwccFeedback(5, [1_000]), 0);

    // Assert: 3 世代目 (131077) に対応する
    expect(out.map((p) => p.extSeq)).toEqual([0x10000 * 2 + 5]);
  });

  test("送信確認が 1 件だけ順序外に届いても、0xffff をまたいで全パケットを照合できる", () => {
    // Arrange: RTCRtpSender と同じ拡張 TSN 65500..65560 を、65510 と 65511 だけ逆順に記録する
    const adapter = new TwccFeedbackAdapter(60_000);
    const sent = Array.from({ length: 61 }, (_, i) => 65500 + i);
    const order = [...sent];
    [order[10], order[11]] = [order[11]!, order[10]!];
    for (const seq of order) {
      adapter.onSent(twccSentInfo(seq, 100, 0));
    }

    // Act: 全パケット受信の feedback（16-bit 番号 65500 から 61 件、wrap をまたぐ）
    const out = adapter.onFeedback(
      wireTwccFeedback(
        65500,
        sent.map((_, i) => 1_000 + i * 100),
      ),
      0,
    );

    // Assert: 履歴は削られず、すべてが元の拡張番号で受信として照合される
    expect(out.map((p) => p.extSeq)).toEqual(sent);
    expect(out.every((p) => p.received)).toBe(true);
    expect(adapter.latestSentSeq).toBe(65560);
  });

  test("最初の周回の境界で 65536 の確認が 65535 より先に届いても、両方を元の番号で照合できる", () => {
    // Arrange: 拡張 TSN 65534, 65536, 65535, 65537 の順で送信確認が届く
    const adapter = new TwccFeedbackAdapter(60_000);
    for (const seq of [65534, 65536, 65535, 65537]) {
      adapter.onSent(twccSentInfo(seq, 100, 0));
    }

    // Act: 16-bit 番号 65534 から 4 件（0 と 1 を含む）の受信 feedback
    const out = adapter.onFeedback(
      wireTwccFeedback(65534, [1_000, 1_100, 1_200, 1_300]),
      0,
    );

    // Assert: 65535 を 131071 と読まず、TSN 0（= 65536）も一致する
    expect(out.map((p) => p.extSeq)).toEqual([65534, 65535, 65536, 65537]);
    expect(adapter.latestSentSeq).toBe(65537);
  });

  test("32768 の後に遅れて 0 の送信確認が届いても、履歴の番号 span は 32768 未満のまま", () => {
    // Arrange: 拡張 TSN 32768 の確認のあとに、0 の確認が遅れて届く
    const adapter = new TwccFeedbackAdapter(60_000);
    adapter.onSent(twccSentInfo(32768, 100, 1_000));

    // Act: 0 の送信確認を遅れて渡す
    adapter.onSent(twccSentInfo(0, 100, 900));

    // Assert: 0 は span の外なので残らず、16-bit 番号 0 の候補が 2 世代にならない
    const keys = [...historyOf(adapter).keys()];
    expect(keys).toEqual([32768]);
    expect(adapter.onFeedback(wireTwccFeedback(0, [2_000]), 1_000)).toEqual([]);
  });

  test("順序外に届いた古い送信確認も、後ろの新しい項目に隠れず時間窓で削除される", () => {
    // Arrange: 10・11 を確認したあと、9（送信は 10 より前）の確認が遅れて届く
    const adapter = new TwccFeedbackAdapter(10_000);
    adapter.onSent(twccSentInfo(10, 100, 1_000));
    adapter.onSent(twccSentInfo(11, 100, 5_000));
    adapter.onSent(twccSentInfo(9, 100, 500));

    // Act: 9 だけが 10 秒窓の外になる時刻で掃除する（10・11 は窓の中）
    adapter.prune(10_700);

    // Assert: 窓の中の 10 より後ろに挿入された 9 も、挿入順に関係なく消える
    expect([...historyOf(adapter).keys()]).toEqual([10, 11]);
  });

  test("送信完了が時間窓を超えて遅れた送信確認は、履歴に残らず feedback にも対応しない", () => {
    // Arrange: 時間窓 1 秒、送信開始 0ms・送信完了 20,000ms の送信確認
    const adapter = new TwccFeedbackAdapter(1_000);

    // Act: 送信確認を記録し、直後に feedback を照合する
    adapter.onSent(twccSentInfo(5, 100, 0, { sentAtMs: 20_000 }));
    const out = adapter.onFeedback(wireTwccFeedback(5, [20_010_000]), 20_010);

    // Assert: 完了時刻を「現在」とみなすので窓の外。保存も照合もされない
    expect(adapter.size).toBe(0);
    expect(out).toEqual([]);
  });

  test("送信が止まったあとに時間窓を超えて届いた feedback は、古い送信履歴に対応しない", () => {
    // Arrange: 時間窓 10 秒で 1 件送信し、その後は送信しない（onSent による掃除が起きない）
    const adapter = new TwccFeedbackAdapter(10_000);
    adapter.onSent(twccSentInfo(5, 100, 0));

    // Act: 50 秒後に feedback が届く
    const out = adapter.onFeedback(wireTwccFeedback(5, [50_000_000]), 50_000);

    // Assert: 照合の時点で窓の外なので対応しない
    expect(out).toEqual([]);
    expect(adapter.size).toBe(0);
  });

  test("遅れて届いた古い feedback で unwrap の基準が後退しない", () => {
    // Arrange: wrap をまたいで 65530..65545 を送信
    const adapter = new TwccFeedbackAdapter(60_000);
    for (let s = 65530; s <= 65545; s++) {
      adapter.onSent(twccSentInfo(s, 100, 0));
    }

    // Act: wrap 後の feedback → wrap 前の遅延 feedback → wrap 後の続き
    const after = adapter.onFeedback(wireTwccFeedback(0, [1_000, 1_100]), 0);
    const late = adapter.onFeedback(wireTwccFeedback(65530, [900]), 0);
    const next = adapter.onFeedback(wireTwccFeedback(2, [1_200]), 0);

    // Assert: それぞれ正しい世代の extended 番号に対応する
    expect(after.map((p) => p.extSeq)).toEqual([65536, 65537]);
    expect(late.map((p) => p.extSeq)).toEqual([65530]);
    expect(next.map((p) => p.extSeq)).toEqual([65538]);
  });

  test("未受信と報告済みの packet だけに correction を付け（fbPktCount が同じ合成 feedback）、reset で忘れる", () => {
    // Arrange: 3 packet を送り、2 番を未受信と報告する
    const adapter = new TwccFeedbackAdapter(10_000);
    const send = () => {
      for (let seq = 1; seq <= 3; seq++) {
        adapter.onSent(twccSentInfo(seq, 100, 1_000 + seq));
      }
    };
    const flags = (base: number, recvUs: (number | undefined)[]) =>
      adapter
        .onFeedback(wireTwccFeedback(base, recvUs), 1_100)
        .map((p) => [p.extSeq, p.received, p.correction]);
    send();
    expect(flags(1, [1_010_000, undefined])).toEqual([
      [1, true, false],
      [2, false, false],
    ]);

    // Act / Assert: 2 番の再報告と訂正には付き、初めて報告する 3 番には付かない
    expect(flags(2, [undefined])).toEqual([[2, false, true]]);
    expect(flags(2, [1_020_000, 1_021_000])).toEqual([
      [2, true, true],
      [3, true, false],
    ]);

    // Act: 未受信と報告したあとに reset し、同じ番号を送り直す
    adapter.reset();
    send();
    flags(1, [undefined, 1_010_000]);
    adapter.reset();
    send();

    // Assert: 前の報告は残っていない
    expect(flags(1, [1_010_000])).toEqual([[1, true, false]]);
  });

  test("未受信の報告が失われた訂正は、次の feedback が欠落なしに番号を飛ばしたときに訂正と分かる", () => {
    // Arrange: 10 packet を送り、1〜2 番の報告だけが届く
    const adapter = new TwccFeedbackAdapter(10_000);
    for (let seq = 1; seq <= 10; seq++) {
      adapter.onSent(twccSentInfo(seq, 100, 1_000 + seq));
    }
    const receive = (base: number, length: number, count: number) => {
      const recvUs = Array.from({ length }, (_, i) => 1_010_000 + i * 1_000);
      const packets = adapter.onFeedback(
        wireTwccFeedback(base, recvUs, count),
        1_100,
      );
      const { gap, unconfirmed, previous } = adapter.order;
      return { late: packets.map((p) => p.late), gap, unconfirmed, previous };
    };
    receive(1, 2, 0);

    // Act / Assert: 3〜6 番の報告 (count 1) が失われ、4 番の訂正が先に届く。まだ判別できない
    expect(receive(4, 1, 2)).toEqual({
      late: [false],
      gap: true,
      unconfirmed: true,
      previous: "regular",
    });
    // Act / Assert: 続く count 3 が 5〜6 番を飛ばすので、直前は訂正だった
    expect(receive(7, 2, 3)).toEqual({
      late: [false, false],
      gap: true,
      unconfirmed: true,
      previous: "correction",
    });
    // Act / Assert: count 4 は隙間なく続くので、直前は通常の報告だった
    expect(receive(9, 2, 4)).toEqual({
      late: [false, false],
      gap: false,
      unconfirmed: false,
      previous: "regular",
    });
    // Act / Assert: 遅れて届いた count 1 は順序外で、訂正ではない
    const reordered = adapter.onFeedback(
      wireTwccFeedback(3, [1_010_000], 1),
      1_100,
    );
    expect(reordered).toMatchObject([
      { extSeq: 3, late: true, correction: false },
    ]);
    expect(adapter.order.forward).toBe(false);
  });

  test("報告が欠けた区間の自分の packet を、訂正と分かった分を除いて一度ずつ順に返す", () => {
    // Arrange: 10 packet のうち 5 番は別の sender のもの。1〜2 番の報告だけが届く
    const adapter = new TwccFeedbackAdapter(10_000);
    for (let seq = 1; seq <= 10; seq++) {
      if (seq !== 5) adapter.onSent(twccSentInfo(seq, 100, 1_000 + seq));
    }
    const missing = (base: number, length: number, count: number) => {
      const recvUs = Array.from({ length }, (_, i) => 1_010_000 + i * 1_000);
      adapter.onFeedback(wireTwccFeedback(base, recvUs, count), 1_100);
      return adapter.order.missing.map((sent) => sent.wideSeq);
    };
    expect(missing(1, 2, 0)).toEqual([]);

    // Act / Assert: 3〜6 番の報告が失われ、4 番の訂正が届く。その手前だけが欠けている
    expect(missing(4, 1, 2)).toEqual([3]);
    // Act / Assert: 直前が訂正と分かり、受信済みの 4 番を除く全体が欠けている
    expect(missing(7, 2, 3)).toEqual([3, 6]);
    // Act / Assert: 続きの報告の前に欠けているものはない
    expect(missing(9, 2, 4)).toEqual([]);
  });

  test("境界の損失を報告しない受信側では、feedback が失われた後も、番号の飛びを訂正と判定しない", () => {
    // Arrange: count 1 が 3 番を飛ばし、報告しない受信側だと分かっている
    const adapter = new TwccFeedbackAdapter(10_000);
    for (let seq = 1; seq <= 20; seq++) {
      adapter.onSent(twccSentInfo(seq, 100, 1_000 + seq));
    }
    const receive = (base: number, count: number) => {
      adapter.onFeedback(
        wireTwccFeedback(base, [1_010_000, 1_011_000], count),
        1_100,
      );
      const { missing, unconfirmed, previous } = adapter.order;
      const seqs = missing.map((sent) => sent.wideSeq);
      return { missing: seqs, unconfirmed, previous };
    };
    receive(1, 0);
    receive(4, 1);

    // Act / Assert: count 2 が失われた後の報告は、まだ確定しない
    expect(receive(9, 3)).toEqual({
      missing: [6, 7, 8],
      unconfirmed: true,
      previous: "regular",
    });
    // Act / Assert: 続く報告が 11 番を飛ばしても、直前は通常の報告で、連鎖もしない
    for (const [base, count] of [
      [12, 4],
      [15, 5],
    ] as const) {
      expect(receive(base, count)).toEqual({
        missing: [],
        unconfirmed: false,
        previous: "regular",
      });
    }
  });

  test("報告が隙間なく続いたまま fbPktCount が 0 に戻ったら、順序外ではなく数え直しとして扱う", () => {
    // Arrange: 6 packet を送り、count 40 まで報告を受けている
    const adapter = new TwccFeedbackAdapter(10_000);
    for (let seq = 1; seq <= 6; seq++) {
      adapter.onSent(twccSentInfo(seq, 100, 1_000 + seq));
    }
    const receive = (base: number, count: number) =>
      adapter.onFeedback(
        wireTwccFeedback(base, [1_010_000, 1_011_000], count),
        1_100,
      );
    receive(1, 40);

    // Act: 続きの番号を count 0 と 1 で受ける
    const orders = [3, 5].map((base, count) => {
      receive(base, count);
      return adapter.order;
    });

    // Assert: 2 通目には欠落も順序の乱れもない
    expect(orders[1]).toMatchObject({ gap: false, unconfirmed: false });
  });

  test("feedback が失われていないのに番号を飛ばす受信側では、前の feedback を訂正と判定しない", () => {
    // Arrange: 境界の損失を報告しない受信側 (各 feedback を受信した最小の番号から始める)
    const adapter = new TwccFeedbackAdapter(10_000);
    for (let seq = 1; seq <= 9; seq++) {
      adapter.onSent(twccSentInfo(seq, 100, 1_000 + seq));
    }

    // Act: 3 と 6 を飛ばした feedback を、続いた count で受ける
    const orders = [1, 4, 7].map((base, count) => {
      adapter.onFeedback(
        wireTwccFeedback(base, [1_010_000, 1_011_000], count),
        1_100,
      );
      return adapter.order;
    });

    // Assert: 番号が飛んでも報告は連続しているため、計測を区切らない
    for (const order of orders.slice(1)) {
      expect(order).toMatchObject({
        gap: false,
        unconfirmed: false,
        previous: "regular",
      });
    }
  });
});

/** Test-only read: the adapter's send history keyed by extended sequence. */
function historyOf(adapter: TwccFeedbackAdapter) {
  return (adapter as unknown as { history: Map<number, unknown> }).history;
}
