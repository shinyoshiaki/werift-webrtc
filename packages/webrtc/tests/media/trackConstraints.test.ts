import { stripUnsupportedConstraints } from "../../src/media/trackConstraints";

describe("trackConstraints", () => {
  test("stripUnsupportedConstraints copies known keys and keeps supported advanced sets", () => {
    // Arrange: 既知・未知・advanced を含む制約
    const input = {
      deviceId: "camera-1",
      width: 1920,
      advanced: [
        { mimeType: "video/VP8", frameRate: 30 },
        { deviceId: { exact: "camera-2" } },
      ],
    };

    // Act: 未対応キーを除去した制約を作る
    const result = stripUnsupportedConstraints(input);

    // Assert: 既知キーだけが残り、advanced は各要素で未対応キーを落とす
    expect(result).toEqual({
      deviceId: "camera-1",
      advanced: [
        { mimeType: "video/VP8" },
        { deviceId: { exact: "camera-2" } },
      ],
    });
    expect(stripUnsupportedConstraints(undefined)).toEqual({});
  });
});
