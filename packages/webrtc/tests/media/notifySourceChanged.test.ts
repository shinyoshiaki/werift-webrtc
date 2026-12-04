import { MediaStreamTrack } from "../../src";

describe("MediaStreamTrack.notifySourceChanged timestampStep", () => {
  test.each([Number.NaN, 1.5, -1, 2 ** 32, Infinity])(
    "rejects %s with RangeError",
    (timestampStep) => {
      // Arrange: 音声トラック。
      const track = new MediaStreamTrack({ kind: "audio" });

      // Act: 範囲外 / 非整数の step で通知する。
      const notify = () =>
        track.notifySourceChanged(
          { sequenceNumber: 0, timestamp: 0 },
          { timestampStep },
        );

      // Assert: RangeError で拒否する。
      expect(notify).toThrow(RangeError);
    },
  );

  test.each([undefined, 0, 1, 960, 2 ** 32 - 1])(
    "accepts %s",
    (timestampStep) => {
      // Arrange: 音声トラック。
      const track = new MediaStreamTrack({ kind: "audio" });

      // Act / Assert: 整数の範囲内 (または未指定) は通る。
      expect(() =>
        track.notifySourceChanged(
          { sequenceNumber: 0, timestamp: 0 },
          { timestampStep },
        ),
      ).not.toThrow();
    },
  );
});
