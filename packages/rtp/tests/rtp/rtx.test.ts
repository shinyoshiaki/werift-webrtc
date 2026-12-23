import { type ExtensionProfile, RtpHeader, RtpPacket } from "../../src/rtp/rtp";
import { unwrapRtx, wrapRtx } from "../../src/rtp/rtx";

describe("rtp/rtx", () => {
  test("wrap/unwrap preserves sequence number including wrap boundary", () => {
    // Arrange: sequence number が 16 bit 境界の 65535
    const original = new RtpPacket(
      new RtpHeader({
        payloadType: 96,
        marker: true,
        sequenceNumber: 65535,
        timestamp: 1234,
        ssrc: 0x11223344,
      }),
      Buffer.from([1, 2, 3]),
    );

    // Act: RTX に包んでから元の RTP に戻す
    const rtx = wrapRtx(original, 97, 1, 0x55667788);
    const restored = unwrapRtx(rtx, 96, 0x11223344);

    // Assert: 元の sequence number / payload が保持されること
    expect(rtx.payload.readUInt16BE(0)).toBe(65535);
    expect(restored.header.sequenceNumber).toBe(65535);
    expect(restored.payload.equals(Buffer.from([1, 2, 3]))).toBe(true);
    expect(restored.header.ssrc).toBe(0x11223344);
    expect(restored.header.payloadType).toBe(96);
  });

  test.each([
    {
      name: "appbits 付き two-byte",
      profile: 0x1003,
      extensions: [{ id: 20, payload: Buffer.from([1, 2]) }],
    },
    {
      name: "汎用 profile",
      profile: 0xabcd,
      extensions: [{ id: 0, payload: Buffer.from([1, 2, 3, 4]) }],
    },
  ])(
    "wrapRtx は元パケットの extension profile (appbits 付き two-byte・汎用 profile) と拡張ブロックを引き継ぐ ($name)",
    ({ profile, extensions }) => {
      // Arrange: 指定の profile と拡張を持つ元パケット
      const original = new RtpPacket(
        new RtpHeader({
          payloadType: 96,
          sequenceNumber: 7,
          ssrc: 0x11223344,
          extension: true,
          extensionProfile: profile as ExtensionProfile,
          extensions,
        }),
        Buffer.from([9]),
      );

      // Act: RTX に包み、書いてから読み戻す
      const rtx = wrapRtx(original, 97, 1, 0x55667788);
      const parsed = RtpPacket.deSerialize(rtx.serialize());

      // Assert: RTX でも profile と拡張がそのまま残る
      expect(rtx.header.extensionProfile).toBe(profile);
      expect(parsed.header.extensionProfile).toBe(profile);
      expect(parsed.header.extensions).toEqual(extensions);
      // Assert: RTX の拡張は元パケットと別の要素オブジェクトで、送信時の書き換えが元に及ばない
      expect(rtx.header.extensions[0]).not.toBe(original.header.extensions[0]);
    },
  );

  test.each([
    {
      name: "one-byte",
      profile: 0xbede,
      extensions: [{ id: 5, payload: Buffer.from([7]) }],
    },
    {
      name: "appbits 付き two-byte",
      profile: 0x1003,
      extensions: [{ id: 20, payload: Buffer.from([1, 2]) }],
    },
    {
      name: "汎用 profile",
      profile: 0xabcd,
      extensions: [{ id: 0, payload: Buffer.from([1, 2, 3, 4]) }],
    },
    { name: "拡張なし", profile: 0xbede, extensions: [] },
  ])(
    "unwrapRtx は RTX パケットの extension profile と拡張を復元パケットへ引き継ぐ ($name)",
    ({ profile, extensions }) => {
      // Arrange: 拡張を持つ元パケットを RTX に包んで書き、読み戻したもの
      const original = new RtpPacket(
        new RtpHeader({
          payloadType: 96,
          sequenceNumber: 7,
          ssrc: 0x11223344,
          extension: extensions.length > 0,
          extensionProfile: profile as ExtensionProfile,
          extensions,
        }),
        Buffer.from([9]),
      );
      const rtx = RtpPacket.deSerialize(
        wrapRtx(original, 97, 1, 0x55667788).serialize(),
      );

      // Act: 元のパケットに戻す
      const restored = unwrapRtx(rtx, 96, 0x11223344);

      // Assert: 書いたバイト列が元のパケットと同じ (profile と拡張を含む)
      expect(restored.serialize()).toEqual(original.serialize());
      expect(restored.header.extensions).toEqual(extensions);
    },
  );

  test("unwrap rejects RTX payload shorter than 2 bytes", () => {
    // Arrange: original seq を載せられない短い RTX
    const rtx = new RtpPacket(
      new RtpHeader({ payloadType: 97, sequenceNumber: 1, ssrc: 1 }),
      Buffer.from([0x01]),
    );

    // Act / Assert: RangeError ではなく明示的に拒否する
    expect(() => unwrapRtx(rtx, 96, 0x11223344)).toThrow(/too short/i);
    expect(() =>
      unwrapRtx(
        new RtpPacket(new RtpHeader({ payloadType: 97 }), Buffer.alloc(0)),
        96,
        1,
      ),
    ).toThrow(/too short/i);
  });
});
