import { describe, expect, test } from "vitest";

import { WrittenRtpTimeline } from "../../src/media/sender/writtenTimeline";

describe("media/sender/writtenTimeline", () => {
  test("送信前は基準が分からず、最初の送信で出力との差を学ぶ", () => {
    // Arrange
    const timeline = new WrittenRtpTimeline();

    // Act / Assert: 書き込みだけでは最後の出力は分からない。
    timeline.written(1000);
    expect(timeline.lastOutput()).toBeUndefined();

    // Act / Assert: 送信で offset (5000 - 1000) を学び、以後の書き込みにも使う。
    timeline.sent(1000, 5000);
    timeline.written(1960);
    expect(timeline.lastOutput()).toBe(5960);
  });

  test("切り替え直後の 1 件目が送信前に落ちたら、実際に最初に送ったパケットで offset を確定する", () => {
    // Arrange: 出力 5000 から step 960 で切り替える。
    const timeline = new WrittenRtpTimeline();
    timeline.switchFrom(5000, 960);

    // Act: 1 件目 (入力 50000) は書き込まれたが落ち、2 件目 (50960) が送られる (RtpContinuity は 5960 に書き換える)。
    timeline.written(50_000);
    const provisional = timeline.lastOutput();
    timeline.written(50_960);
    timeline.sent(50_960, 5960);

    // Assert: 送信前は 1 件目からの暫定値、送信後は実際の送信が基準になる。
    expect(provisional).toBe(5960);
    expect(timeline.lastOutput()).toBe(5960);
  });

  test("2 つの切り替えの間に何も送られなければ、書き込んだパケットの暫定の出力から続ける", () => {
    // Arrange: 出力 5000 から step 960 で切り替え、新ソースを 2 件書き込む (どちらも送られない)。
    const timeline = new WrittenRtpTimeline();
    timeline.switchFrom(5000, 960);
    timeline.written(50_000);
    timeline.written(50_960);

    // Act: 次の切り替えの基準を求める。
    const from = timeline.lastOutput();

    // Assert: 1 件目 = 5960、2 件目 = 6920 として続ける。
    expect(from).toBe(6920);
  });

  test("書き込みのない切り替えが続けば、前の切り替えの基準を引き継ぐ", () => {
    // Arrange
    const timeline = new WrittenRtpTimeline();
    timeline.switchFrom(5000, 960);

    // Act / Assert: 何も書き込まれていないので、基準は 5000 のまま。
    expect(timeline.lastOutput()).toBe(5000);
  });

  test("reset の後は次の送信まで基準が分からない", () => {
    // Arrange
    const timeline = new WrittenRtpTimeline();
    timeline.sent(1000, 5000);

    // Act
    timeline.reset();
    timeline.written(2000);

    // Assert
    expect(timeline.lastOutput()).toBeUndefined();
  });
});
