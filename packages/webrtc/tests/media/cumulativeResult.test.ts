import { describe, expect, test } from "vitest";
import { CumulativeResult } from "../../src/media/sender/cumulativeResult";

const SIZE = 1_000;

type Report = "received" | "lost" | "missing";

/** Arrange: a measurement right after missing reports of older packets. */
function afterGap() {
  const result = new CumulativeResult();
  result.addMissing([{ size: SIZE, sendingAtMs: 1 }]);
  return result;
}

/**
 * Arrange: one frame sent at once, received 20ms later. `reports` is what the
 * feedback says about its packets, in send order.
 */
function addFrame(
  result: CumulativeResult,
  sentAtMs: number,
  ...reports: [count: number, report?: Report][]
) {
  result.packetSent(sentAtMs);
  let n = 0;
  for (const [count, report = "received"] of reports) {
    const packets = Array.from({ length: count }, () => ({
      size: SIZE,
      sendingAtMs: sentAtMs,
    }));
    if (report === "missing") result.addMissing(packets);
    for (const { size } of report === "missing" ? [] : packets) {
      if (report === "lost") result.addLost(size, sentAtMs);
      else result.addPacket(size, sentAtMs, sentAtMs + 20 + n * 0.1);
      n++;
    }
  }
}

/** Arrange: packets every 2ms from `fromMs` until before `untilMs`. */
function addSteady(
  result: CumulativeResult,
  fromMs: number,
  untilMs: number,
  report: Report = "received",
) {
  for (let ms = fromMs; ms < untilMs; ms += 2) {
    if (report === "received") result.addPacket(SIZE, ms, ms + 20);
    else if (report === "lost") result.addLost(SIZE, ms);
    else result.addMissing([{ size: SIZE, sendingAtMs: ms }]);
  }
}

/** Arrange: the send record of packets every 2ms. */
function recordSteady(
  result: CumulativeResult,
  fromMs: number,
  untilMs: number,
) {
  for (let ms = fromMs; ms < untilMs; ms += 2) result.packetSent(ms);
}

const counted = ({ numPackets, sendIntervalMs }: CumulativeResult) => ({
  numPackets,
  sendIntervalMs,
});

describe("CumulativeResult", () => {
  test("欠落がなければ、最初から最後の packet までをすべて数える", () => {
    // Arrange
    const result = new CumulativeResult();

    // Act: 100ms 間隔のフレームを 2 つ加える
    addFrame(result, 1_000, [10]);
    addFrame(result, 1_100, [10]);

    // Assert: 未完結の末尾のフレームも含む
    expect(counted(result)).toEqual({ numPackets: 20, sendIntervalMs: 100 });
  });

  test("欠落の後は、次のフレームが始まるまで、そのフレームの個数も時間も数えない", () => {
    // Arrange: 欠落の直後から始める
    const result = afterGap();

    // Act: 起点になるフレームと、未完結のフレームを加える
    addFrame(result, 1_000, [10]);
    addFrame(result, 1_200, [22]);

    // Assert: まだ何も確定していない
    expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });

    // Act: 次のフレームの先頭を加える
    addFrame(result, 1_400, [1]);

    // Assert: 2 つ目のフレームだけが、起点からの 200ms で確定する
    expect(counted(result)).toEqual({ numPackets: 22, sendIntervalMs: 200 });
    expect(result.sendBitrate).toBe((22 * SIZE * 8_000) / 200);
  });

  test.each<[string, [number, Report?][], number, number]>([
    ["途中", [[3], [4, "missing"], [3]], 6, 10],
    ["先頭", [[4, "missing"], [6]], 6, 10],
    ["途中 (報告の半分は損失)", [[2], [3, "lost"], [4, "missing"], [1]], 3, 5],
  ])(
    "フレームの%sの報告が欠けたら、送信の記録にある大きさを、届いた割合だけ数える",
    (_, reports, numPackets, receivedPackets) => {
      // Arrange: 起点になるフレーム
      const result = afterGap();
      addFrame(result, 1_000, [10]);

      // Act: 一部の報告が欠けたフレームと、次のフレームの先頭を加える
      addFrame(result, 1_100, ...reports);
      addFrame(result, 1_200, [1]);

      // Assert: 個数は報告された packet だけ、レートは欠けた分も含む
      expect(counted(result)).toEqual({ numPackets, sendIntervalMs: 100 });
      expect(result.sendBitrate).toBe((receivedPackets * SIZE * 8_000) / 100);
    },
  );

  test("フレームの最後の報告が欠けたら、次のフレームと合わせて 1 つの単位にする", () => {
    // Arrange: 起点になるフレームと、最後の 4 個の報告が欠けたフレーム
    const result = afterGap();
    addFrame(result, 1_000, [10]);
    addFrame(result, 1_100, [6], [4, "missing"]);

    // Act: 次のフレームを加える
    addFrame(result, 1_200, [10]);

    // Assert: 終わりの受信時刻が分からないので、まだ確定しない
    expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });

    // Act: その次のフレームの先頭を加える
    addFrame(result, 1_300, [1]);

    // Assert: 2 フレーム分が 200ms で確定し、レートは送信レートに等しい
    expect(counted(result)).toEqual({ numPackets: 16, sendIntervalMs: 200 });
    expect(result.sendBitrate).toBe((20 * SIZE * 8_000) / 200);
  });

  test("後の packet に追い越された packet の後では、単位を区切らない", () => {
    // Arrange: 起点になるフレームと、最後の packet だけが先に着いたフレーム
    const result = afterGap();
    addFrame(result, 1_000, [10]);
    result.packetSent(1_100);
    result.addPacket(SIZE, 1_100, 1_190);

    // Act: 遅れた packet より先に着いた、次のフレームの先頭を加える
    result.packetSent(1_150);
    result.addPacket(SIZE, 1_150, 1_170);

    // Assert: 遅れた受信時刻をフレームの終わりに使わない
    expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });
  });

  test("報告された分が 2 割に満たなければ、レートを出さない", () => {
    // Arrange: 起点になるフレーム
    const result = afterGap();
    addFrame(result, 1_000, [10]);

    // Act: 100 個のうち 19 個だけが報告されたフレームを確定させる
    addFrame(result, 1_100, [81, "missing"], [19]);
    addFrame(result, 1_200, [1]);

    // Assert: 時間は数えるが、レートは有限の値にならない
    expect(result.sendIntervalMs).toBe(100);
    expect(result.sendBitrate).toBeNaN();
    expect(result.receiveBitrate).toBeNaN();
  });

  test("訂正かもしれない feedback の分を取り消すと、その前の状態に戻る", () => {
    // Arrange: 確定分のある計測を記録し、停止をはさむフレームを加える
    const result = afterGap();
    for (const ms of [1_000, 1_100, 1_200]) addFrame(result, ms, [10]);
    const state = () => ({
      ...counted(result),
      added: result.addedPackets,
      sendBitrate: result.sendBitrate,
    });
    const before = state();
    result.mark();
    for (const ms of [1_300, 1_400, 2_500, 2_600, 2_700]) {
      addFrame(result, ms, [10]);
    }
    expect(result.numPackets).toBeGreaterThan(before.numPackets);

    // Act: 記録した状態に戻す
    result.restore();

    // Assert: 停止より前の確定分も含めて残らない
    expect(state()).toEqual(before);
  });

  test.each<[string, Report]>([
    ["報告された", "received"],
    ["報告が欠けた", "missing"],
  ])(
    "500ms を超える停止は、%s packet で再開しても、確定分の時間に入らない",
    (_, firstReport) => {
      // Arrange: 欠落の後の 2 フレーム
      const result = afterGap();
      addFrame(result, 1_000, [10]);
      addFrame(result, 1_100, [10]);

      // Act: 3 秒停止してから 4 フレーム送る
      addFrame(result, 4_000, [10, firstReport]);
      for (const ms of [4_100, 4_200, 4_300]) addFrame(result, ms, [10]);

      // Assert: 確定分に入る時間は、フレームの間隔 100ms の倍数だけになる
      const { numPackets, sendIntervalMs } = counted(result);
      expect(sendIntervalMs).toBeLessThanOrEqual(300);
      expect(numPackets).toBe(sendIntervalMs / 10);
      expect(numPackets).toBeGreaterThan(0);
    },
  );

  test("途切れない送信は、報告の欠落をまたいで 100ms ごとに数え、直前にフレームがあれば 200ms 分を待つ", () => {
    // Arrange: 途切れの直後から 150ms 分。長いフレームの途中かもしれない
    const result = afterGap();
    result.packetSent(900);
    recordSteady(result, 1_000, 1_300);
    addSteady(result, 1_000, 1_150);
    expect(result.numPackets).toBe(0);

    // Act: 20ms 分の報告が欠けた後に、合計 200ms を超えるまで続ける
    addSteady(result, 1_150, 1_170, "missing");
    addSteady(result, 1_170, 1_204);

    // Assert: 欠けた時間も含めて 200ms 分を数え、レートは送信レートに等しい
    expect(counted(result)).toEqual({ numPackets: 90, sendIntervalMs: 200 });
    expect(result.sendBitrate).toBe((SIZE * 8_000) / 2);
  });

  test("途切れない送信の途中の packet が届かなくても、フレームの終わりとは扱わない", () => {
    // Arrange: 2ms ごとの送信の記録
    const result = afterGap();
    recordSteady(result, 1_000, 1_800);

    // Act: 途中の 10ms 分が届かない
    addSteady(result, 1_600, 1_650);
    addSteady(result, 1_650, 1_660, "lost");
    addSteady(result, 1_660, 1_704);

    // Assert: それまでの分を捨てず、届いた packet だけを 100ms 分で数える
    expect(counted(result)).toEqual({ numPackets: 45, sendIntervalMs: 100 });
    expect(result.sendBitrate).toBe((45 * SIZE * 8_000) / 100);
  });

  test("報告の欠落に隠れたフレームの終わりは、送信の記録から分かる", () => {
    // Arrange: 80ms かけて送るフレームを 100ms ごとに送る
    const result = afterGap();
    for (let ms = 1_000; ms < 1_500; ms += 100) {
      recordSteady(result, ms, ms + 80);
    }

    // Act: フレームの間 (20ms) を含む報告だけが、毎回失われる
    for (let ms = 1_000; ms < 1_500; ms += 100) {
      addSteady(result, ms, ms + 2, "missing");
      addSteady(result, ms + 2, ms + 78);
      addSteady(result, ms + 78, ms + 80, "missing");
    }

    // Assert: フレーム内だけのレートを積み上げない
    expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });
  });

  test("途切れない送信に見えた分は、フレームの終わりが見えたら捨てる", () => {
    // Arrange: 欠落の後、200ms 以上かけて送るフレーム
    const result = afterGap();
    recordSteady(result, 1_000, 1_220);
    addSteady(result, 1_000, 1_220);
    expect(result.numPackets).toBeGreaterThan(0);

    // Act: 間隔を空けて次のフレームを始める
    result.packetSent(1_400);
    addSteady(result, 1_400, 1_402);

    // Assert: フレーム内だけのレートは残らない
    expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });
  });

  test("欠落をまたいだ計測の次は、欠落がなくても最後の起点から完結した単位で続ける", () => {
    // Arrange: 欠落の後に 1 フレームが確定している
    const result = afterGap();
    for (const ms of [1_000, 1_100, 1_200]) addFrame(result, ms, [10]);
    expect(counted(result)).toEqual({ numPackets: 10, sendIntervalMs: 100 });

    for (const ms of [1_300, 1_400]) {
      // Act: 次の計測へ進む
      result.next();

      // Assert: 確定分は持ち越さない
      expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });

      // Act: 1 フレーム加える
      addFrame(result, ms, [10]);

      // Assert: 前の計測で未完結だったフレームを、1 回だけ数える
      expect(result.hasGap).toBe(true);
      expect(counted(result)).toEqual({ numPackets: 10, sendIntervalMs: 100 });
    }
  });

  test("時間切れの後は、その計測に欠落があったときだけ完結した単位で測り続ける", () => {
    // Arrange: 欠落のある計測
    const result = afterGap();
    addFrame(result, 1_000, [10]);

    // Act: 時間切れでやり直し、2 フレーム加える
    result.timeout();
    addFrame(result, 2_000, [10]);
    addFrame(result, 2_100, [10]);

    // Assert: まだ完結した単位で測っている
    expect(result.hasGap).toBe(true);
    expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });

    // Act: 欠落のないまま再び時間切れになり、2 フレーム加える
    result.timeout();
    addFrame(result, 3_000, [10]);
    addFrame(result, 3_100, [10]);

    // Assert: 通常の計測として、すべての packet を数える
    expect(result.hasGap).toBe(false);
    expect(counted(result)).toEqual({ numPackets: 20, sendIntervalMs: 100 });
  });

  test("reset の後に古い状態を持ち越さない", () => {
    // Arrange: 確定分と未完結分のある計測
    const result = afterGap();
    for (const ms of [1_000, 1_100, 1_200]) addFrame(result, ms, [10]);
    result.mark();
    addSteady(result, 1_300, 1_700);

    // Act: reset してから、訂正の取り消しも呼ぶ
    result.reset();
    result.restore();

    // Assert: 続けて加えた packet を、新しい計測と同じに数える
    const fresh = new CumulativeResult();
    for (const each of [result, fresh]) {
      addFrame(each, 1_800, [10]);
      addFrame(each, 1_900, [10]);
    }
    const state = (r: CumulativeResult) => ({
      ...counted(r),
      added: r.addedPackets,
      first: r.firstPacketSentAtMs,
      hasGap: r.hasGap,
      sendBitrate: r.sendBitrate,
      receiveBitrate: r.receiveBitrate,
    });
    expect(state(result)).toEqual(state(fresh));
  });
});
