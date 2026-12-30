import { describe, expect, test } from "vitest";
import { CumulativeResult } from "../../src/media/sender/cumulativeResult";

const SIZE = 1_000;

/** Arrange: one frame of `count` packets sent at once, received 20ms later. */
function addFrame(result: CumulativeResult, sentAtMs: number, count: number) {
  result.packetSent(sentAtMs);
  for (let i = 0; i < count; i++) {
    result.addPacket(SIZE, sentAtMs, sentAtMs + 20 + i * 0.1);
  }
}

/** Arrange: packets sent every 2ms from `fromMs` until before `untilMs`. */
function addSteady(result: CumulativeResult, fromMs: number, untilMs: number) {
  for (let ms = fromMs; ms < untilMs; ms += 2) {
    result.addPacket(SIZE, ms, ms + 20);
  }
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
    addFrame(result, 1_000, 10);
    addFrame(result, 1_100, 10);

    // Assert: 未完結の末尾のフレームも含む
    expect(counted(result)).toEqual({ numPackets: 20, sendIntervalMs: 100 });
  });

  test("欠落の後は、次のフレームが始まるまで、そのフレームの個数も時間も数えない", () => {
    // Arrange: 欠落の直後から始める
    const result = new CumulativeResult();
    result.closeSegment();

    // Act: 起点になるフレームと、未完結のフレームを加える
    addFrame(result, 1_000, 10);
    addFrame(result, 1_200, 22);

    // Assert: まだ何も確定していない
    expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });

    // Act: 次のフレームの先頭を加える
    addFrame(result, 1_400, 1);

    // Assert: 2 つ目のフレームだけが、起点からの 200ms で確定する
    expect(counted(result)).toEqual({ numPackets: 22, sendIntervalMs: 200 });
    expect(result.sendBitrate).toBe((22 * SIZE * 8_000) / 200);
  });

  test("区間を閉じても確定分だけが残り、2 回閉じても二重に数えない", () => {
    // Arrange: 確定したフレーム 2 つと、欠落で切れたフレーム
    const result = new CumulativeResult();
    for (const [ms, count] of [
      [1_000, 5],
      [1_100, 10],
      [1_200, 10],
      [1_300, 3],
    ] as const) {
      addFrame(result, ms, count);
    }

    // Act: 続けて 2 回閉じる
    result.closeSegment();
    result.closeSegment();

    // Assert: 先頭と末尾のフレームは数えない
    expect(counted(result)).toEqual({ numPackets: 20, sendIntervalMs: 200 });
  });

  test("訂正と確定した区間を捨てると、その前の状態に戻る", () => {
    // Arrange: 確定分のある計測に、停止をはさむ区間を加える
    const result = new CumulativeResult();
    for (const ms of [1_000, 1_100, 1_200]) addFrame(result, ms, 10);
    result.closeSegment();
    const before = { ...counted(result), added: result.addedPackets };
    for (const ms of [1_300, 1_400, 1_500, 2_500, 2_600, 2_700]) {
      addFrame(result, ms, 10);
    }
    expect(result.numPackets).toBeGreaterThan(before.numPackets);

    // Act: 区間を捨てる
    result.dropSegment();

    // Assert: 停止より前の確定分も含めて残らない
    expect({ ...counted(result), added: result.addedPackets }).toEqual(before);
  });

  test("500ms を超える停止は、確定分の時間に入らない", () => {
    // Arrange: 欠落の後の 2 フレーム
    const result = new CumulativeResult();
    result.closeSegment();
    addFrame(result, 1_000, 10);
    addFrame(result, 1_100, 10);

    // Act: 3 秒停止してから 3 フレーム送る
    for (const ms of [4_100, 4_200, 4_300]) addFrame(result, ms, 10);

    // Assert: 停止の前の 1 フレームと、再開後の起点の次の 1 フレームを数える
    expect(counted(result)).toEqual({ numPackets: 20, sendIntervalMs: 200 });
  });

  test("途切れない送信は、区間をまたいで 100ms ごとに数え、直前にフレームがあれば 200ms 分を待つ", () => {
    // Arrange: 途切れの直後から 150ms 分。長いフレームの途中かもしれない
    const result = new CumulativeResult();
    result.packetSent(900);
    for (let ms = 1_000; ms < 1_300; ms += 2) result.packetSent(ms);
    result.closeSegment();
    addSteady(result, 1_000, 1_150);
    expect(result.numPackets).toBe(0);

    // Act: 短い欠落の後に、合計 200ms を超えるまで続ける
    result.closeSegment();
    addSteady(result, 1_170, 1_240);

    // Assert: 欠落の時間を除いた 200ms 分だけを数え、レートは送信レートに等しい
    expect(counted(result)).toEqual({ numPackets: 100, sendIntervalMs: 200 });
    expect(result.sendBitrate).toBe((SIZE * 8_000) / 2);
  });

  test("途切れない送信の途中の packet が届かなくても、フレームの終わりとは扱わない", () => {
    // Arrange: 2ms ごとの送信の記録
    const result = new CumulativeResult();
    for (let ms = 1_000; ms < 1_800; ms += 2) result.packetSent(ms);
    result.closeSegment();

    // Act: 途中の 10ms 分が届かない
    addSteady(result, 1_600, 1_650);
    addSteady(result, 1_660, 1_702);

    // Assert: それまでの分を捨てず、届いた packet だけを 100ms 分で数える
    expect(counted(result)).toEqual({ numPackets: 45, sendIntervalMs: 100 });
  });

  test("報告の欠落に隠れたフレームの終わりは、送信の記録から分かる", () => {
    // Arrange: 80ms かけて送るフレームを 100ms ごとに送る。最初の途切れより前から送信を記録する
    const result = new CumulativeResult();
    for (let frameMs = 1_000; frameMs < 1_500; frameMs += 100) {
      for (let ms = frameMs; ms < frameMs + 80; ms += 2) result.packetSent(ms);
    }
    result.closeSegment();

    // Act: フレームの間 (20ms) を含む報告だけが、毎回失われる
    for (let frameMs = 1_000; frameMs < 1_500; frameMs += 100) {
      addSteady(result, frameMs + 2, frameMs + 78);
      result.closeSegment();
    }

    // Assert: フレーム内だけのレートを積み上げない
    expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });
  });

  test("フレームに分かれていない送信が続いていれば、100ms 分で数える", () => {
    // Arrange: 600ms の間、途切れずに送った記録がある
    const result = new CumulativeResult();
    for (let ms = 1_000; ms < 1_800; ms += 2) result.packetSent(ms);
    result.closeSegment();

    // Act: 欠落の後の 100ms 分を加える
    addSteady(result, 1_600, 1_702);

    // Assert: 長いフレームの一部ではないと分かっているので、200ms 分を待たない
    expect(counted(result)).toEqual({ numPackets: 50, sendIntervalMs: 100 });
  });

  test("途切れない送信に見えた分は、フレームの終わりが見えたら捨てる", () => {
    // Arrange: 欠落の後、200ms 以上かけて送るフレーム
    const result = new CumulativeResult();
    result.closeSegment();
    for (let ms = 1_000; ms < 1_220; ms += 2) result.packetSent(ms);
    addSteady(result, 1_000, 1_220);
    expect(result.numPackets).toBeGreaterThan(0);

    // Act: 間隔を空けて次のフレームを始める
    result.packetSent(1_400);
    addSteady(result, 1_400, 1_402);

    // Assert: フレーム内だけのレートは残らない
    expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });
  });

  test("欠落をまたいだ計測の次は最後の起点から続け、欠落のない計測が済んだら通常の計測に戻る", () => {
    // Arrange: 欠落をまたいだ計測で 1 フレームが確定している
    const result = new CumulativeResult();
    result.closeSegment();
    for (const ms of [1_000, 1_100, 1_200]) addFrame(result, ms, 10);
    expect(counted(result)).toEqual({ numPackets: 10, sendIntervalMs: 100 });

    // Act: 次の計測へ進み、1 フレーム加える
    result.next();
    expect(counted(result)).toEqual({ numPackets: 0, sendIntervalMs: 0 });
    addFrame(result, 1_300, 10);

    // Assert: 前の計測で未完結だったフレームを、1 回だけ数える
    expect(result.hasGap).toBe(true);
    expect(counted(result)).toEqual({ numPackets: 10, sendIntervalMs: 100 });

    // Act: 欠落のないまま次へ進む
    result.next();
    addFrame(result, 1_400, 10);

    // Assert: 通常の計測として数える
    expect(result.hasGap).toBe(false);
    expect(counted(result)).toEqual({ numPackets: 10, sendIntervalMs: 0 });
  });

  test("reset の後に古い状態を持ち越さない", () => {
    // Arrange: 確定分と未完結分のある計測
    const result = new CumulativeResult();
    for (const ms of [1_000, 1_100, 1_200]) addFrame(result, ms, 10);
    result.closeSegment();
    addSteady(result, 1_300, 1_700);

    // Act: reset してから、訂正の取り消しも呼ぶ
    result.reset();
    result.dropSegment();

    // Assert: 続けて加えた packet を、新しい計測と同じに数える
    const fresh = new CumulativeResult();
    for (const each of [result, fresh]) {
      addFrame(each, 1_200, 10);
      addFrame(each, 1_300, 10);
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
