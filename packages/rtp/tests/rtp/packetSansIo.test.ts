import { ExtensionProfiles, RtpHeader, RtpPacket } from "../../src/rtp/rtp";
import { buildRawRtp, createPaddingOnlyRtpPacket } from "./rtpTestUtils";

describe("RtpHeader / RtpPacket Sans-I/O behavior", () => {
  test("RtpHeader constructor keeps defaults, copies declared fields, accepts explicit undefined and drops undeclared fields", () => {
    // Arrange: 既定・明示値・明示 undefined・未宣言プロパティを渡す
    const defaults = new RtpHeader();
    const extra = { unknownField: 123 } as Partial<RtpHeader>;
    const explicitUndefined = new RtpHeader({
      sequenceNumber: undefined,
      extensions: undefined,
    });
    const filled = new RtpHeader({
      sequenceNumber: 0x1234,
      padding: true,
      csrc: [1, 2],
      extensionLength: 4,
    });

    // Act: コンストラクタの結果を読む
    const unknown = (
      new RtpHeader({ sequenceNumber: 1, ...extra }) as unknown as {
        unknownField?: number;
      }
    ).unknownField;

    // Assert: 既定値と明示フィールド、undefined の扱い、未宣言プロパティの非コピー
    expect(new RtpHeader(undefined)).toStrictEqual(defaults);
    expect(new RtpHeader({})).toStrictEqual(defaults);
    expect(defaults.version).toBe(2);
    expect(defaults.sequenceNumber).toBe(0);
    expect(defaults.extensions).toEqual([]);
    expect(filled.sequenceNumber).toBe(0x1234);
    expect(filled.padding).toBe(true);
    expect(filled.csrc).toEqual([1, 2]);
    expect(filled.extensionLength).toBe(4);
    expect(explicitUndefined.sequenceNumber).toBeUndefined();
    expect(explicitUndefined.extensions).toBeUndefined();
    expect(unknown).toBeUndefined();
  });

  test("clone makes an independent header while sharing csrc, extensions and payload", () => {
    // Arrange: 配列と payload を持つパケット
    const original = new RtpPacket(
      new RtpHeader({
        sequenceNumber: 7,
        csrc: [11, 22],
        extensions: [{ id: 1, payload: Buffer.from([0xaa]) }],
        padding: true,
        paddingSize: 4,
      }),
      Buffer.from([1, 2, 3]),
    );

    // Act: clone してヘッダーのみ変更する
    const cloned = original.clone();
    cloned.header.sequenceNumber = 99;

    // Assert: ヘッダーは別インスタンスで独立、配列と payload は参照共有
    expect(cloned.header).not.toBe(original.header);
    expect(original.header.sequenceNumber).toBe(7);
    expect(cloned.header.csrc).toBe(original.header.csrc);
    expect(cloned.header.extensions).toBe(original.header.extensions);
    expect(cloned.payload).toBe(original.payload);
    expect(cloned.header.paddingSize).toBe(4);
  });

  test.each([0, 2, 15])(
    "known bytes: CSRC count %i reads each CSRC once and keeps payloadOffset",
    (count) => {
      // Arrange: CSRC を指定した既知のバイト列
      const csrc = Array.from({ length: count }, (_, i) => 0x01020304 + i);
      const raw = buildRawRtp({ csrc, payload: Buffer.from([5, 6]) });

      // Act: デシリアライズして再度シリアライズする
      const header = RtpHeader.deSerialize(raw);
      const packet = RtpPacket.deSerialize(raw);

      // Assert: CSRC と payloadOffset が一致し、往復で同じバイト列になる
      expect(header.csrc).toEqual(csrc);
      expect(header.csrcLength).toBe(count);
      expect(header.payloadOffset).toBe(12 + count * 4);
      expect(packet.payload).toEqual(Buffer.from([5, 6]));
      expect(packet.serialize()).toEqual(raw);
    },
  );

  test("known bytes: no extension, one-byte, two-byte and unknown extension profiles set payloadOffset and values", () => {
    // Arrange: 拡張なし / 1 バイト形式 / 2 バイト形式 / 未知プロファイル
    const noExtension = buildRawRtp({ payload: Buffer.from([1]) });
    const oneByte = buildRawRtp({
      extensionProfile: ExtensionProfiles.OneByte,
      extensionBody: Buffer.from([0x10, 0xaa]),
    });
    const twoByte = buildRawRtp({
      extensionProfile: ExtensionProfiles.TwoByte,
      extensionBody: Buffer.from([0x01, 0x01, 0xbb]),
    });
    const unknown = buildRawRtp({
      extensionProfile: 0x1234,
      extensionBody: Buffer.from([1, 2, 3, 4]),
    });

    // Act: それぞれデシリアライズする
    const h0 = RtpHeader.deSerialize(noExtension);
    const h1 = RtpHeader.deSerialize(oneByte);
    const h2 = RtpHeader.deSerialize(twoByte);
    const hu = RtpHeader.deSerialize(unknown);

    // Assert: 値と payloadOffset がバイト列どおり
    expect(h0.extension).toBe(false);
    expect(h0.payloadOffset).toBe(12);
    expect(h1.extensions).toEqual([{ id: 1, payload: Buffer.from([0xaa]) }]);
    expect(h1.payloadOffset).toBe(20);
    expect(h2.extensions).toEqual([{ id: 1, payload: Buffer.from([0xbb]) }]);
    expect(h2.payloadOffset).toBe(20);
    expect(hu.extensionProfile).toBe(0x1234);
    expect(hu.extensions).toEqual([
      { id: 0, payload: Buffer.from([1, 2, 3, 4]) },
    ]);
    expect(hu.payloadOffset).toBe(20);
  });

  test("truncated CSRC header is rejected", () => {
    // Arrange: CC=2 を宣言するが CSRC が足りない 12 バイト
    const raw = buildRawRtp({ csrc: [1, 2] });
    const truncated = raw.subarray(0, 12);

    // Act / Assert: 固定ヘッダーはあるが CSRC が揃わないので拒否する
    expect(raw[0] & 0x0f).toBe(2);
    expect(() => RtpHeader.deSerialize(truncated)).toThrow(/too short/);
    expect(() => RtpPacket.deSerialize(truncated)).toThrow(/too short/);
  });

  test.each([1, 255])(
    "padding length %i is accepted for padding-only and payload packets",
    (paddingSize) => {
      // Arrange: padding 長 1 / 255 の padding-only と payload 付きパケット
      const paddingOnly = createPaddingOnlyRtpPacket({ paddingSize });
      const withPayload = buildRawRtp({
        payload: Buffer.from([1, 2]),
        paddingSize,
      });

      // Act: それぞれ往復する
      const parsedOnly = RtpPacket.deSerialize(paddingOnly.serialize());
      const parsedPayload = RtpPacket.deSerialize(withPayload);

      // Assert: padding 長と payload が復元される
      expect(parsedOnly.header.paddingSize).toBe(paddingSize);
      expect(parsedOnly.payload.length).toBe(0);
      expect(parsedPayload.header.paddingSize).toBe(paddingSize);
      expect(parsedPayload.payload).toEqual(Buffer.from([1, 2]));
    },
  );
});
